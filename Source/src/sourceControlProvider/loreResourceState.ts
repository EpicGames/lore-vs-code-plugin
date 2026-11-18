// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import {
  Command,
  FileDecoration,
  SourceControlResourceDecorations,
  SourceControlResourceState,
  ThemeColor,
  Uri,
  l10n,
} from "vscode";
import { LoreChangeType } from "../loreProvider/loreProvider";

/**
 * Letter shown against a resource, matching the Lore CLI. Copy and conflict share `C`,
 * so the letter cannot double as the change type — see {@link LoreChangeType}.
 */
const letters: Record<LoreChangeType, string> = {
  [LoreChangeType.ADD]: "A",
  [LoreChangeType.MODIFY]: "M",
  [LoreChangeType.DELETE]: "D",
  [LoreChangeType.STAGE]: "S",
  [LoreChangeType.CONFLICT]: "C",
  [LoreChangeType.MOVE]: "V",
  [LoreChangeType.COPY]: "C",
};

const tooltips: Record<LoreChangeType, string> = {
  [LoreChangeType.ADD]: l10n.t("Added"),
  [LoreChangeType.MODIFY]: l10n.t("Modified"),
  [LoreChangeType.DELETE]: l10n.t("Deleted"),
  [LoreChangeType.STAGE]: l10n.t("Staged"),
  [LoreChangeType.CONFLICT]: l10n.t("Conflict"),
  [LoreChangeType.MOVE]: l10n.t("Moved"),
  [LoreChangeType.COPY]: l10n.t("Copied"),
};

/**
 * Tooltip naming where a file came from, for the change types that record an origin.
 * Undefined when the change type has none, or when the origin is unknown.
 */
export const changeOriginTooltip = (
  type: LoreChangeType,
  fromPath?: string
): string | undefined => {
  if (!fromPath) {
    return undefined;
  }
  if (type === LoreChangeType.MOVE) {
    return l10n.t("Moved from {0}", fromPath);
  }
  if (type === LoreChangeType.COPY) {
    return l10n.t("Copied from {0}", fromPath);
  }
  return undefined;
};

const decorations: Record<LoreChangeType, SourceControlResourceDecorations> = {
  [LoreChangeType.ADD]: {},
  [LoreChangeType.MODIFY]: {},
  [LoreChangeType.DELETE]: {
    strikeThrough: true,
  },
  [LoreChangeType.STAGE]: {},
  [LoreChangeType.CONFLICT]: {},
  [LoreChangeType.MOVE]: {},
  [LoreChangeType.COPY]: {},
};

export class LoreResourceState implements SourceControlResourceState {
  constructor(
    private _uri: Uri,
    private _changeType: LoreChangeType,
    private _command: Command,
    private _repositoryId: string,
    private _contextValue?: string,
    /** Where the file came from, for a move or a copy — `LoreChange.fromPath`. */
    private _fromPath?: string
  ) {}

  get resourceUri(): Uri {
    return this._uri;
  }

  get command(): Command {
    return this._command;
  }

  get decorations(): SourceControlResourceDecorations {
    return decorations[this._changeType];
  }

  get contextValue(): string {
    return this._contextValue ?? "";
  }

  get changeType(): LoreChangeType {
    return this._changeType;
  }

  get fromPath(): string | undefined {
    return this._fromPath;
  }

  get letter(): string {
    return letters[this._changeType];
  }

  get tooltip(): string {
    return (
      changeOriginTooltip(this._changeType, this._fromPath) ??
      tooltips[this._changeType]
    );
  }

  get color(): ThemeColor | undefined {
    if (this._changeType === LoreChangeType.ADD)
      return new ThemeColor("loreDecoration.added");
    if (this._changeType === LoreChangeType.MODIFY)
      return new ThemeColor("loreDecoration.modified");
    if (this._changeType === LoreChangeType.DELETE)
      return new ThemeColor("loreDecoration.deleted");
    if (
      this._changeType === LoreChangeType.STAGE ||
      this._changeType === LoreChangeType.MOVE ||
      this._changeType === LoreChangeType.COPY
    )
      return new ThemeColor("loreDecoration.modified");
  }

  get resourceDecoration(): FileDecoration {
    const res = new FileDecoration(this.letter, this.tooltip, this.color);
    return res;
  }
  get repositoryId(): string {
    return this._repositoryId;
  }
}
