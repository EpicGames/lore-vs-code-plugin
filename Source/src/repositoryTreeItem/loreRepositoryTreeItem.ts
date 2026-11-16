// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { ThemeIcon, TreeItem, TreeItemCollapsibleState } from "vscode";
import type { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";

/**
 * Root node grouping one repository's items in a view shared by every Lore repository
 * in the workspace (Revision History, Branches). Shown only when more than one
 * repository is open. With a single repository the views stay flat.
 *
 * VS Code exposes no public API for the repository selected in the Repositories view
 * (`SourceControl.selected` is still a proposed API), so the views cannot follow that
 * selection. Showing every repository under its own node is the deterministic
 * alternative.
 *
 * Labelled like the Repositories view: by the workspace folder name, which is the root
 * URI the source control was created with.
 */
export class LoreRepositoryTreeItem extends TreeItem {
  constructor(public readonly loreSourceControl: LoreSourceControl) {
    const folder = loreSourceControl.getWorkspaceFolder();
    super(folder.name, TreeItemCollapsibleState.Expanded);
    this.id = `repository:${folder.uri.toString()}`;
    this.iconPath = new ThemeIcon("repo");
    this.contextValue = "loreRepository";
    this.tooltip = loreSourceControl.getRepoRootPath();
  }

  public getParent(): null {
    return null;
  }
}

/** Key identifying a source control in the shared views: one entry per workspace folder. */
export const repositoryKey = (loreSourceControl: LoreSourceControl): string =>
  loreSourceControl.getWorkspaceFolder().uri.toString();

/** Workspace order, as the folders appear in the explorer, with the name as a tiebreak. */
export const compareByWorkspaceFolder = (
  a: LoreSourceControl,
  b: LoreSourceControl
): number => {
  const fa = a.getWorkspaceFolder();
  const fb = b.getWorkspaceFolder();
  return fa.index - fb.index || fa.name.localeCompare(fb.name);
};
