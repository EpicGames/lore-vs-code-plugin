// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { ThemeIcon, TreeItem, TreeItemCollapsibleState, l10n } from "vscode";
import {
  LoreChange,
  LoreChangeType,
  LoreRevisionAsset,
} from "../loreProvider/loreProvider";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { loreUri } from "../util/loreUri";
import { overlay } from "../overlay/overlay";
import { ownProperty, substringAfterLastOccurence } from "../util/util";

const changeTypeMap: Record<LoreChangeType, string> = {
  [LoreChangeType.ADD]: l10n.t("Added"),
  [LoreChangeType.MODIFY]: l10n.t("Modified"),
  [LoreChangeType.DELETE]: l10n.t("Deleted"),
  [LoreChangeType.STAGE]: l10n.t("Staged"),
  [LoreChangeType.CONFLICT]: l10n.t("Conflict"),
  [LoreChangeType.MOVE]: l10n.t("Moved"),
  [LoreChangeType.COPY]: l10n.t("Copied"),
};

/** A revision-asset shell for the diff command, which only reads path/revision/type/fromPath. */
const toDiffAsset = (
  path: string,
  revision: string,
  type: LoreChangeType,
  fromPath = ""
): LoreRevisionAsset => ({
  id: `${path}:${revision}`,
  path,
  hash: "",
  size: 0,
  name: "",
  class: "",
  type,
  revision,
  fromPath,
});

export class LoreBranchDiffTreeItem extends TreeItem {
  constructor(
    public readonly change: LoreChange,
    sourceRevision: string,
    targetRevision: string,
    public readonly loreSourceControl: LoreSourceControl
  ) {
    const name = substringAfterLastOccurence(change.path, "/");
    super(name, TreeItemCollapsibleState.None);

    this.id = `${change.path}:${sourceRevision}:${targetRevision}`;
    // A conflict is decorated (and described) as one; its type carries the
    // change relative to the target tip, which decides the shape of the diff
    // below — a tip that deleted the path has no content to read, so such a
    // conflict must diff as a delete or an add, not tip-to-tip.
    const decorationType = change.conflict
      ? LoreChangeType.CONFLICT
      : change.type;
    this.tooltip = l10n.t(
      "File: {0}\nChange type: {1}",
      change.path,
      changeTypeMap[decorationType]
    );
    let extension = substringAfterLastOccurence(name, ".");
    if (extension === name) {
      extension = "";
    }
    this.iconPath =
      ownProperty(overlay.fileExtensionIconPaths, extension) || ThemeIcon.File;
    this.resourceUri = loreUri(
      this.loreSourceControl.getRepositoryId(),
      change.path,
      sourceRevision,
      [{ key: "type", value: decorationType }]
    );
    // The same read-only lore-URI diff the Revision History view opens: the file
    // at the source (active) branch tip against it at the target branch tip — for a
    // move or a copy, against the origin path at the target tip.
    this.command =
      this.loreSourceControl.selectAssetRevisionDiffCommand(
        toDiffAsset(change.path, sourceRevision, change.type, change.fromPath),
        toDiffAsset(change.path, targetRevision, LoreChangeType.MODIFY)
      ) ?? undefined;
  }
}
