// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as vscode from "vscode";
import {
  LoreChange,
  LoreChangeType,
  LoreRevisionAsset,
} from "../loreProvider/loreProvider";
import { LoreQuickDiffProvider } from "../quickDiffProvider/loreQuickDiffProvider";
import { removePrefix, toRepoRelativeUriPath } from "../util/util";
import { loreUri } from "../util/loreUri";

export interface DiffCommandContext {
  repositoryId: string;
  repoRootPath: string;
  quickDiffProvider: LoreQuickDiffProvider;
}

const isMoveOrCopy = (type: LoreChangeType) =>
  type === LoreChangeType.MOVE || type === LoreChangeType.COPY;

/** Diff editor title for a path that holds no content in the current revision. */
const newPathDiffTitle = (type: LoreChangeType, relativePath: string) => {
  if (type === LoreChangeType.MOVE) {
    return vscode.l10n.t("{0} (Moved)", relativePath);
  }
  if (type === LoreChangeType.COPY) {
    return vscode.l10n.t("{0} (Copied)", relativePath);
  }
  return vscode.l10n.t("{0} (Untracked)", relativePath);
};
const toRepoRootRelativePath = (ctx: DiffCommandContext, fsPath: string) =>
  toRepoRelativeUriPath(ctx.repoRootPath, fsPath);

export const workingTreeDiffCommand = (
  ctx: DiffCommandContext,
  localRevision: string,
  docUri: vscode.Uri,
  change: LoreChange
): vscode.Command => {
  // A move or a copy has content on both sides, but the "before" lives at the origin
  // path rather than at this one, so the diff is taken against that instead.
  if (isMoveOrCopy(change.type) && change.fromPath) {
    const fromUri = loreUri(ctx.repositoryId, change.fromPath, localRevision);
    return {
      title: vscode.l10n.t("Show changes"),
      command: "vscode.diff",
      arguments: [
        fromUri,
        docUri,
        change.type === LoreChangeType.MOVE
          ? vscode.l10n.t(
              "{0} → {1} (Moved)",
              change.fromPath,
              vscode.workspace.asRelativePath(docUri.fsPath)
            )
          : vscode.l10n.t(
              "{0} → {1} (Copied)",
              change.fromPath,
              vscode.workspace.asRelativePath(docUri.fsPath)
            ),
      ],
      tooltip: vscode.l10n.t("Diff your changes"),
    };
  }

  // Without an origin there is nothing to put on the left, so a move or a copy falls
  // back to the same empty-document diff an add gets.
  if (change.type === LoreChangeType.ADD || isMoveOrCopy(change.type)) {
    const repositoryUri = ctx.quickDiffProvider.provideOriginalResource?.(
      docUri,
      null
    );
    const emptyUri = ctx.quickDiffProvider.provideEmptyResource([
      { key: "path", value: removePrefix(repositoryUri?.path ?? "", "/") },
      {
        key: "repository",
        value: repositoryUri ? ctx.repositoryId : "",
      },
    ]);
    return {
      title: vscode.l10n.t("Show changes"),
      command: "vscode.diff",
      arguments: [
        emptyUri,
        docUri,
        newPathDiffTitle(
          change.type,
          vscode.workspace.asRelativePath(docUri.fsPath)
        ),
      ],
      tooltip: vscode.l10n.t("Diff your changes"),
    };
  }

  if (change.type === LoreChangeType.DELETE) {
    const repositoryUri = ctx.quickDiffProvider.provideOriginalResource?.(
      docUri,
      null
    );
    const emptyUri = ctx.quickDiffProvider.provideEmptyResource([
      { key: "path", value: removePrefix(repositoryUri?.path ?? "", "/") },
      {
        key: "repository",
        value: repositoryUri ? ctx.repositoryId : "",
      },
    ]);
    return {
      title: vscode.l10n.t("Show changes"),
      command: "vscode.diff",
      arguments: [
        repositoryUri,
        emptyUri,
        vscode.l10n.t(
          "{0} (Deleted)",
          vscode.workspace.asRelativePath(docUri.fsPath)
        ),
      ],
      tooltip: vscode.l10n.t("Diff your changes"),
    };
  }

  const repositoryUri = ctx.quickDiffProvider.provideOriginalResource?.(
    docUri,
    null
  );

  return {
    title: vscode.l10n.t("Show changes"),
    command: "vscode.diff",
    arguments: [
      repositoryUri,
      docUri,
      vscode.l10n.t(
        "{0} (Modified)",
        vscode.workspace.asRelativePath(docUri.fsPath)
      ),
    ],
    tooltip: vscode.l10n.t("Diff your changes"),
  };
};

export const assetRevisionDiffCommand = (
  ctx: DiffCommandContext,
  selectedRevision: LoreRevisionAsset,
  prevRevision: LoreRevisionAsset | null
): vscode.Command | null => {
  // A move or a copy has content on both sides: the "before" is the origin path as it
  // was in the previous revision, the "after" is the destination in this one.
  if (
    isMoveOrCopy(selectedRevision.type) &&
    selectedRevision.fromPath &&
    prevRevision
  ) {
    const fromUri = loreUri(
      ctx.repositoryId,
      toRepoRootRelativePath(ctx, selectedRevision.fromPath),
      prevRevision.revision
    );
    const toUri = loreUri(
      ctx.repositoryId,
      toRepoRootRelativePath(ctx, selectedRevision.path),
      selectedRevision.revision
    );
    return {
      title: vscode.l10n.t("Show changes"),
      command: "vscode.diff",
      arguments: [
        fromUri,
        toUri,
        `${selectedRevision.fromPath} → ${selectedRevision.path}: ${prevRevision.revision} → ${selectedRevision.revision}`,
      ],
    };
  }

  // Without an origin or a previous revision there is nothing to put on the left, so
  // a move or a copy falls back to the same empty-document diff an add gets.
  if (
    selectedRevision.type === LoreChangeType.ADD ||
    isMoveOrCopy(selectedRevision.type)
  ) {
    const toUri = loreUri(
      ctx.repositoryId,
      toRepoRootRelativePath(ctx, selectedRevision.path),
      selectedRevision.revision
    );
    const fromUri = ctx.quickDiffProvider.provideEmptyResource([
      { key: "path", value: removePrefix(toUri.path, "/") },
      { key: "repository", value: ctx.repositoryId },
    ]);
    return {
      title: vscode.l10n.t("Show changes"),
      command: "vscode.diff",
      arguments: [
        fromUri,
        toUri,
        `${selectedRevision.path}: ${selectedRevision.revision}`,
      ],
    };
  }

  if (selectedRevision.type === LoreChangeType.DELETE && prevRevision) {
    const fromUri = loreUri(
      ctx.repositoryId,
      toRepoRootRelativePath(ctx, prevRevision.path),
      prevRevision.revision
    );
    const toUri = ctx.quickDiffProvider.provideEmptyResource([
      { key: "path", value: removePrefix(fromUri.path, "/") },
      { key: "repository", value: ctx.repositoryId },
    ]);
    return {
      title: vscode.l10n.t("Show changes"),
      command: "vscode.diff",
      arguments: [
        fromUri,
        toUri,
        `${selectedRevision.path}: ${prevRevision.revision} → ${selectedRevision.revision}`,
      ],
    };
  }

  if (selectedRevision.type === LoreChangeType.MODIFY && prevRevision) {
    const toUri = loreUri(
      ctx.repositoryId,
      toRepoRootRelativePath(ctx, selectedRevision.path),
      selectedRevision.revision
    );
    const fromUri = loreUri(
      ctx.repositoryId,
      toRepoRootRelativePath(ctx, prevRevision.path),
      prevRevision.revision
    );
    return {
      title: vscode.l10n.t("Show changes"),
      command: "vscode.diff",
      arguments: [
        fromUri,
        toUri,
        `${selectedRevision.path}: ${prevRevision.revision} → ${selectedRevision.revision}`,
      ],
    };
  }
  return null;
};
