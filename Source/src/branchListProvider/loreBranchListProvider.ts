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
} from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { LoreBranch } from "../loreProvider/loreProvider";
import { LoreBranchListTreeItem } from "./loreBranchListTreeItem";
import {
  compareByWorkspaceFolder,
  LoreRepositoryTreeItem,
  repositoryKey,
} from "../repositoryTreeItem/loreRepositoryTreeItem";

export type LoreBranchListNode =
  LoreBranchListTreeItem | LoreRepositoryTreeItem;

interface RepositoryEntry {
  loreSourceControl: LoreSourceControl;
  node: LoreRepositoryTreeItem;
  rootBranches: LoreBranchListTreeItem[];
  allBranches: LoreBranchListTreeItem[];
}

/**
 * Branches of every Lore repository in the workspace. The view is a single tree
 * shared by all repositories, so state is kept per repository: with one repository
 * the branches are the roots, with several each repository gets a
 * {@link LoreRepositoryTreeItem} root holding its branches.
 */
export class LoreBranchListProvider
  implements TreeDataProvider<LoreBranchListNode>, Disposable
{
  private _onDidChange = new EventEmitter<
    LoreBranchListNode | void | LoreBranchListNode[]
  >();
  private repositories = new Map<string, RepositoryEntry>();

  constructor(private logger: LogOutputChannel) {}

  get onDidChangeTreeData(): Event<
    LoreBranchListNode | void | LoreBranchListNode[]
  > {
    return this._onDidChange.event;
  }

  /**
   * Register a repository so the tree groups by repository as soon as a second one
   * exists, before its branch list has arrived. Re-registering the same folder
   * replaces the previous source control.
   */
  addSourceControl(loreSourceControl: LoreSourceControl) {
    this.entryFor(loreSourceControl);
    this._onDidChange.fire();
  }

  /** Drop a repository's branches. A no-op if the folder has since been re-registered. */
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
        rootBranches: [],
        allBranches: [],
      };
      this.repositories.set(key, entry);
    }
    return entry;
  }

  emitBranchListChanged(
    branches: LoreBranch[],
    loreSourceControl: LoreSourceControl
  ) {
    // Parentless branches at the root, children under their parent, both sorted
    // by name. The parent is the nearest ancestor still in the list — a branch is
    // a pointer into the revision tree, so it remains a descendant even when an
    // intermediate branch has been deleted; it then nests under the grandparent.
    // A branch with no surviving ancestor falls to the root rather than
    // disappearing.
    const sorted = [...branches].sort((a, b) => a.name.localeCompare(b.name));
    const itemsById = new Map(
      sorted.map((branch) => [
        branch.id,
        new LoreBranchListTreeItem(branch, loreSourceControl),
      ])
    );
    const roots: LoreBranchListTreeItem[] = [];
    for (const branch of sorted) {
      const item = itemsById.get(branch.id)!;
      const nearestAncestorId = branch.ancestorIds.find((id) =>
        itemsById.has(id)
      );
      const parentItem = nearestAncestorId
        ? itemsById.get(nearestAncestorId)
        : undefined;
      if (parentItem) {
        parentItem.addChild(item);
      } else {
        roots.push(item);
      }
    }
    const entry = this.entryFor(loreSourceControl);
    entry.rootBranches = roots;
    entry.allBranches = [...itemsById.values()];
    this._onDidChange.fire(); // update root element
  }

  refreshTreeItems() {
    for (const entry of this.repositories.values()) {
      entry.allBranches.forEach((branch) => branch.refreshRelativeDate());
    }
    this._onDidChange.fire();
  }

  getTreeItem(treeItem: LoreBranchListNode): TreeItem | Thenable<TreeItem> {
    this.logger.debug("getTreeItem", treeItem);
    return treeItem;
  }

  getChildren(
    treeItem?: LoreBranchListNode
  ): ProviderResult<LoreBranchListNode[]> {
    this.logger.debug("getChildren", treeItem);
    if (!treeItem) {
      const entries = this.sortedEntries();
      if (entries.length > 1) {
        return entries.map((entry) => entry.node);
      }
      return entries.length === 1 ? this.rootBranchesOf(entries[0]) : [];
    }
    if (treeItem instanceof LoreRepositoryTreeItem) {
      const entry = this.repositories.get(
        repositoryKey(treeItem.loreSourceControl)
      );
      return entry ? this.rootBranchesOf(entry) : [];
    }
    return treeItem.getChildren();
  }

  private sortedEntries(): RepositoryEntry[] {
    return [...this.repositories.values()].sort((a, b) =>
      compareByWorkspaceFolder(a.loreSourceControl, b.loreSourceControl)
    );
  }

  /**
   * A repository's root branches. Their parent is the repository node when grouped,
   * and nothing when the repository is the only one, so `reveal` resolves either
   * layout.
   */
  private rootBranchesOf(entry: RepositoryEntry): LoreBranchListTreeItem[] {
    const parent = this.repositories.size > 1 ? entry.node : null;
    entry.rootBranches.forEach((branch) => branch.setParent(parent));
    return entry.rootBranches;
  }

  getParent?(treeItem: LoreBranchListNode): ProviderResult<LoreBranchListNode> {
    return treeItem.getParent();
  }

  resolveTreeItem?(
    item: TreeItem,
    _treeItem: LoreBranchListNode,
    _token: CancellationToken
  ): ProviderResult<TreeItem> {
    this.logger.debug("resolveTreeItem", item);
    return item;
  }

  dispose() {
    this._onDidChange.dispose();
  }
}
