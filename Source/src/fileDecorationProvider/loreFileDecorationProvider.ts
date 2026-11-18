// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { ownProperty } from "../util/util";
import {
  CancellationToken,
  Uri,
  Disposable,
  EventEmitter,
  Event,
  LogOutputChannel,
  FileDecorationProvider,
  ProviderResult,
  FileDecoration,
  ThemeColor,
  l10n,
} from "vscode";
import { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { changeOriginTooltip } from "../sourceControlProvider/loreResourceState";
import * as path from "path";
import { LoreChange, LoreChangeType } from "../loreProvider/loreProvider";
import {
  LoreUriType,
  isLoreUriActiveBranchParam,
  isLoreUriActiveRevisionParam,
  isLoreUriAuditParam,
  isLoreUriTypeParam,
  parseLoreUri,
} from "../util/loreUri";

const decorations: Record<LoreChangeType, FileDecoration> = {
  [LoreChangeType.ADD]: {
    badge: "A",
    tooltip: l10n.t("Added"),
    color: new ThemeColor("loreDecoration.added"),
  },
  [LoreChangeType.MODIFY]: {
    badge: "M",
    tooltip: l10n.t("Modified"),
    color: new ThemeColor("loreDecoration.modified"),
  },
  [LoreChangeType.DELETE]: {
    badge: "D",
    tooltip: l10n.t("Deleted"),
    color: new ThemeColor("loreDecoration.deleted"),
  },
  [LoreChangeType.STAGE]: {
    badge: "M",
    tooltip: l10n.t("Staged"),
    color: new ThemeColor("loreDecoration.modified"),
  },
  [LoreChangeType.CONFLICT]: {
    badge: "C",
    tooltip: l10n.t("Conflict"),
    color: new ThemeColor("loreDecoration.conflict"),
  },
  [LoreChangeType.MOVE]: {
    badge: "V",
    tooltip: l10n.t("Moved"),
    color: new ThemeColor("loreDecoration.modified"),
  },
  // Same badge as a conflict, deliberately — the colour is what tells them apart.
  [LoreChangeType.COPY]: {
    badge: "C",
    tooltip: l10n.t("Copied"),
    color: new ThemeColor("loreDecoration.modified"),
  },
};

const ignoredDecoration: FileDecoration = {
  tooltip: l10n.t("Ignored"),
  color: new ThemeColor("loreDecoration.ignored"),
};

const activeRevisionDecorations: Record<string, FileDecoration> = {
  latest: {
    color: new ThemeColor("loreDecoration.activesnapshot.latest"),
  },
  rewound: {
    color: new ThemeColor("loreDecoration.activesnapshot.rewound"),
  },
};

const activeBranchDecoration: FileDecoration = {
  color: new ThemeColor("loreDecoration.activebranch"),
};

// Not "A", which already marks an added file.
const auditDecoration: FileDecoration = {
  badge: "AU",
  tooltip: l10n.t("File audit, read-only"),
  color: new ThemeColor("loreDecoration.audit"),
};

const findMatchingDecoration = (
  changes: LoreChange[],
  repoRootPath: string,
  fsPath: string
) => {
  const change = changes.find(
    (change) => path.join(repoRootPath, change.path) === fsPath
  );
  if (change) {
    const decoration = decorations[change.type];
    // A move or a copy names its origin in the hover, in place of the plain label.
    const originTooltip = changeOriginTooltip(change.type, change.fromPath);
    return originTooltip
      ? { ...decoration, tooltip: originTooltip }
      : decoration;
  }
  return null;
};

/**
 * Provides Lore status decorations for files in the file explorer.
 */
export class LoreFileDecorationProvider
  implements FileDecorationProvider, Disposable
{
  private _onDidChangeFileDecorations = new EventEmitter<
    Uri | Uri[] | undefined
  >();

  constructor(
    private readonly folderLoreSourceControlMap: Map<string, LoreSourceControl>,
    private logger: LogOutputChannel
  ) {}

  dispose(): void {
    this._onDidChangeFileDecorations.dispose();
  }

  get onDidChangeFileDecorations(): Event<Uri | Uri[] | undefined> {
    return this._onDidChangeFileDecorations.event;
  }

  emitFileDecorationsChanged(uris: Uri[]) {
    this._onDidChangeFileDecorations.fire(uris);
  }

  /** Refresh decorations for every file (e.g. after ignore rules change). */
  emitAllFileDecorationsChanged() {
    this._onDidChangeFileDecorations.fire(undefined);
  }

  provideFileDecoration(
    uri: Uri,
    token: CancellationToken
  ): ProviderResult<FileDecoration> {
    if (token.isCancellationRequested) {
      this.logger.debug("provideFileDecoration: Canceled");
      throw new Error("Canceled");
    }

    const fsPath = uri.fsPath;

    const loreUriParsed = parseLoreUri(uri);
    if (loreUriParsed) {
      for (const param of loreUriParsed.params) {
        if (isLoreUriActiveBranchParam(param)) {
          return activeBranchDecoration;
        }
        if (isLoreUriAuditParam(param)) {
          return auditDecoration;
        }
      }
      if (loreUriParsed.type === LoreUriType.REVISION) {
        for (const param of loreUriParsed.params) {
          if (isLoreUriActiveRevisionParam(param)) {
            return ownProperty(activeRevisionDecorations, param.value);
          }
        }
      }
      for (const param of loreUriParsed.params) {
        if (isLoreUriTypeParam(param)) {
          return ownProperty(decorations, param.value);
        }
      }
      return;
    }

    for (const loreSourceControl of this.folderLoreSourceControlMap.values()) {
      const loreProvider = loreSourceControl.getLoreProvider();
      if (!loreProvider?.initialized()) {
        this.logger.debug(
          "provideFileDecoration: loreProvider not initialized"
        );
        continue;
      }

      const repoRootPath = loreSourceControl.getRepoRootPath();
      const status = loreProvider.status();

      const stagedDecoration = findMatchingDecoration(
        status.stagedChanges,
        repoRootPath,
        fsPath
      );
      if (stagedDecoration) {
        return stagedDecoration;
      }

      const unstagedDecoration = findMatchingDecoration(
        status.unstagedChanges,
        repoRootPath,
        fsPath
      );
      if (unstagedDecoration) {
        return unstagedDecoration;
      }

      const untrackedDecoration = findMatchingDecoration(
        status.untrackedChanges,
        repoRootPath,
        fsPath
      );
      if (untrackedDecoration) {
        return untrackedDecoration;
      }

      if (loreProvider.isPathIgnored(uri)) {
        return ignoredDecoration;
      }
    }
    return;
  }
}
