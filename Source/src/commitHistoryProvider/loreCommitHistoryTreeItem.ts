// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import {
  ProviderResult,
  ThemeIcon,
  TreeItem,
  TreeItemCollapsibleState,
  TreeItemLabel,
  l10n,
} from "vscode";
import {
  LORE_FEATURE_FLAGS,
  LoreChangeType,
  LoreRevision,
  LoreRevisionAsset,
} from "../loreProvider/loreProvider";
import { loreUri } from "../util/loreUri";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import {
  LoreRepositoryTreeItem,
  repositoryKey,
} from "../repositoryTreeItem/loreRepositoryTreeItem";
import { changeOriginTooltip } from "../sourceControlProvider/loreResourceState";
import {
  extractFirstRow,
  ownProperty,
  substringAfterLastOccurence,
} from "../util/util";
import { overlay } from "../overlay/overlay";

export interface LoreCommitHistoryTreeItemOptions {
  revision?: LoreRevision;
  loreSourceControl: LoreSourceControl;
  parent?: LoreCommitHistoryTreeItem;
  asset?: LoreRevisionAsset;
  idx: number;
  iconPath?: string | ThemeIcon;
  filePath?: string;
  showDate?: boolean;
}

/** `viewItem` of a file entry in either history view. */
export const REVISION_FILE_CONTEXT = "loreRevisionFile";
/** A file entry with content at its revision; a deletion has none to audit. */
export const AUDITABLE_REVISION_FILE_CONTEXT = "loreRevisionFile.auditable";

const markRevisionFile = (
  item: LoreCommitHistoryTreeItem,
  asset: LoreRevisionAsset
) => {
  item.contextValue =
    asset.type === LoreChangeType.DELETE
      ? REVISION_FILE_CONTEXT
      : AUDITABLE_REVISION_FILE_CONTEXT;
  return item;
};

export enum LoreCommitHistoryTreeItemType {
  REVISION,
  CHANGE,
  FILE,
  LOADMORE,
  LOADINGMORE,
  INFO,
}

const changeTypeMap: Record<LoreChangeType, string> = {
  [LoreChangeType.ADD]: l10n.t("Added"),
  [LoreChangeType.MODIFY]: l10n.t("Modified"),
  [LoreChangeType.DELETE]: l10n.t("Deleted"),
  [LoreChangeType.STAGE]: l10n.t("Staged"),
  [LoreChangeType.CONFLICT]: l10n.t("Conflict"),
  [LoreChangeType.MOVE]: l10n.t("Moved"),
  [LoreChangeType.COPY]: l10n.t("Copied"),
};

const parseAssetName = (asset: LoreRevisionAsset) => {
  const name = substringAfterLastOccurence(asset.path, "/");
  let extension = substringAfterLastOccurence(name, ".");
  if (extension === name) {
    extension = "";
  }
  if (asset.name) {
    return { name: asset.name, extension };
  }
  return { name, extension };
};

export class LoreCommitHistoryTreeItem extends TreeItem {
  private children: LoreCommitHistoryTreeItem[] | null = null;
  private parent: LoreCommitHistoryTreeItem | LoreRepositoryTreeItem | null =
    null;
  public readonly loreSourceControl: LoreSourceControl;
  public readonly revision: LoreRevision | null = null;
  private asset: LoreRevisionAsset | null = null;
  private filePath: string | null = null;
  private showDate: boolean = false;
  public readonly isActiveRevision: boolean = false;

  constructor(
    public readonly label: string | TreeItemLabel,
    public readonly collapsibleState: TreeItemCollapsibleState,
    public readonly type: LoreCommitHistoryTreeItemType,
    {
      revision,
      loreSourceControl,
      parent,
      asset,
      idx,
      iconPath,
      filePath,
      showDate,
    }: LoreCommitHistoryTreeItemOptions
  ) {
    super(label, collapsibleState);

    this.loreSourceControl = loreSourceControl;

    if (parent) {
      this.parent = parent;
    }

    if (revision) {
      this.revision = revision;
    }

    if (asset) {
      this.asset = asset;
    }

    if (filePath) {
      this.filePath = filePath;
    }

    if (showDate) {
      this.showDate = showDate;
    }

    this.refreshRelativeDate();
    // Ids must be unique across the whole view, which is shared by every repository
    // in the workspace. Two folders can be working copies of the same repository and
    // then share revision hashes, so each id is scoped by the folder.
    const idScope = repositoryKey(loreSourceControl);
    if (type === LoreCommitHistoryTreeItemType.REVISION) {
      if (!revision) {
        throw new Error("Missing argument revision");
      }
      this.id = `${idScope}:${revision.hash}`;
      this.tooltip = l10n.t(
        "Revision {0}\nDate: {1}\n\n{2}",
        revision.hash,
        revision.date?.toISOString() ?? "",
        revision.message ?? ""
      );
      this.isActiveRevision =
        revision.hash ===
        this.loreSourceControl.getLoreProvider().status().localRevision.hash;
      if (this.isActiveRevision) {
        this.label = `» ${this.label}`;
        this.resourceUri = loreUri(
          this.loreSourceControl.getLoreProvider().status().repositoryId,
          "",
          revision.hash,
          [
            {
              key: "activeRevision",
              value: idx === 0 ? "latest" : "rewound",
            },
          ]
        );
      }
    } else if (type === LoreCommitHistoryTreeItemType.CHANGE) {
      if (!revision) {
        throw new Error("Missing argument revision");
      }
      if (!asset) {
        throw new Error("Missing argument asset");
      }
      this.id = `${idScope}:${revision.hash} : ${asset.id}`;
      const origin = changeOriginTooltip(asset.type, asset.fromPath);
      this.tooltip = l10n.t(
        "File: {0}\nChange type: {1}\nName: {2}\nDate: {3}\nSize: {4}\nClass: {5}\n",
        asset.path,
        origin
          ? `${changeTypeMap[asset.type]} (${origin})`
          : changeTypeMap[asset.type],
        asset.name,
        asset.date?.toISOString() || "",
        asset.size,
        asset.class
      );
      this.children = [];
      this.iconPath = iconPath || ThemeIcon.File;
      this.resourceUri = loreUri(
        this.loreSourceControl.getLoreProvider().status().repositoryId,
        asset.path,
        revision.hash,
        [
          {
            key: "type",
            value: asset.type,
          },
        ]
      );
      if (
        this.loreSourceControl
          .getLoreProvider()
          .isFeatureFlagEnabled(LORE_FEATURE_FLAGS.loreEnableRevisionDiff)
      ) {
        this.command = {
          command: "extension.lore-vs-code.revision-diff",
          title: l10n.t("Show changes"),
          arguments: [this.loreSourceControl, this.asset?.path, this.asset],
        };
      }
    } else if (type === LoreCommitHistoryTreeItemType.FILE) {
      if (!filePath) {
        throw new Error("Missing argument filePath");
      }
      this.id = `${idScope}:${filePath}`;
      this.tooltip = filePath;
      this.iconPath = iconPath || ThemeIcon.File;
      this.resourceUri = loreUri(
        this.loreSourceControl.getLoreProvider().status().repositoryId,
        filePath
      );
    } else if (type === LoreCommitHistoryTreeItemType.LOADMORE) {
      if (!revision) {
        throw new Error("Missing argument revision");
      }
      this.id = `${idScope}:${revision.hash}_${type}`;
      this.command = {
        command: "extension.lore-vs-code.history-load-more",
        title: l10n.t("Load more"),
        arguments: [this.revision, this.loreSourceControl],
      };
    } else if (type === LoreCommitHistoryTreeItemType.LOADINGMORE) {
      if (!revision) {
        throw new Error("Missing argument revision");
      }
      this.id = `${idScope}:${revision.hash}_${type}`;
      this.command = undefined;
    }
  }

  public filterChildrenByFileExtension(
    ext: string
  ): LoreCommitHistoryTreeItem[] {
    if (!ext || this.type !== LoreCommitHistoryTreeItemType.REVISION)
      return this.children as LoreCommitHistoryTreeItem[];
    if (!this.revision) return [];

    const filtered =
      this.children?.filter((child) => {
        if (child.type !== LoreCommitHistoryTreeItemType.CHANGE) return true;
        const { extension } = parseAssetName(child.asset!);
        return extension.toLocaleLowerCase() === ext;
      }) ?? [];

    if (filtered.length !== this.children?.length) {
      filtered.push(
        new LoreCommitHistoryTreeItem(
          l10n.t(
            "{0} hidden by filters",
            this.children!.length - filtered.length
          ),
          TreeItemCollapsibleState.None,
          LoreCommitHistoryTreeItemType.INFO,
          {
            revision: this.revision,
            loreSourceControl: this.loreSourceControl,
            showDate: false,
            idx: this.children!.length,
          }
        )
      );
    }
    return filtered;
  }

  public getChildren(): ProviderResult<LoreCommitHistoryTreeItem[]> {
    if (this.children) {
      return this.filterChildrenByFileExtension(
        this.loreSourceControl.getLoreProvider().getCommitsFileExtFilter()
      );
    }
    if (this.type === LoreCommitHistoryTreeItemType.CHANGE) {
      return [];
    } else if (this.type === LoreCommitHistoryTreeItemType.REVISION) {
      const revision = this.revision;
      if (!revision) {
        return [];
      }
      return new Promise<LoreCommitHistoryTreeItem[]>((resolve, reject) => {
        this.loreSourceControl
          .getLoreProvider()
          .historyRevisionAssets(revision)
          .then((assets) => {
            this.children = assets.map((asset, idx) => {
              const { name, extension } = parseAssetName(asset);
              const item = new LoreCommitHistoryTreeItem(
                name,
                TreeItemCollapsibleState.None,
                LoreCommitHistoryTreeItemType.CHANGE,
                {
                  revision,
                  loreSourceControl: this.loreSourceControl,
                  parent: this,
                  asset,
                  idx,
                  iconPath: ownProperty(
                    overlay.fileExtensionIconPaths,
                    extension
                  ),
                }
              );
              return markRevisionFile(item, asset);
            });
            resolve(
              this.filterChildrenByFileExtension(
                this.loreSourceControl
                  .getLoreProvider()
                  .getCommitsFileExtFilter()
              )
            );
          })
          .catch((e) => reject(e));
      });
    } else if (this.type === LoreCommitHistoryTreeItemType.FILE) {
      const filePath = this.filePath;
      if (!filePath) {
        return [];
      }
      return new Promise<LoreCommitHistoryTreeItem[]>((resolve, reject) => {
        this.loreSourceControl
          .getLoreProvider()
          .assetHistory(filePath)
          .then((assets) => {
            this.children = assets.map((asset, idx) => {
              const item = new LoreCommitHistoryTreeItem(
                extractFirstRow(asset.revisionMessage ?? "") || asset.revision,
                TreeItemCollapsibleState.None,
                LoreCommitHistoryTreeItemType.CHANGE,
                {
                  revision: {
                    hash: asset.revision,
                    date: asset.date,
                    message: asset.revisionMessage,
                  },
                  loreSourceControl: this.loreSourceControl,
                  parent: this,
                  asset,
                  idx,
                  iconPath: ThemeIcon.Folder,
                  showDate: true,
                }
              );
              return markRevisionFile(item, asset);
            });
            resolve(this.children);
          })
          .catch((e) => {
            if (this.loreSourceControl.getLoreProvider().isNotFoundError(e)) {
              this.children = [];
              resolve(this.children);
            } else {
              reject(e);
            }
          });
      });
    }
    return [];
  }

  public getParent():
    LoreCommitHistoryTreeItem | LoreRepositoryTreeItem | null {
    return this.parent;
  }

  /** Set by the provider on root-level items: the repository node when grouped, else null. */
  public setParent(parent: LoreRepositoryTreeItem | null) {
    this.parent = parent;
  }

  public refreshRelativeDate() {
    if (this.showDate) {
      this.description = this.loreSourceControl
        .getLoreProvider()
        .getRelativeDateTimeStr(this.revision?.date);
    }
  }

  public getAsset(): LoreRevisionAsset | null {
    return this.asset;
  }

  public getChildrenArray() {
    return this.children;
  }

  public clearChildrenArray() {
    this.children = null;
  }
}
