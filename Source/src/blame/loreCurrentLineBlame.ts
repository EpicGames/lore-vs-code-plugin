// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as vscode from "vscode";
import { LoreRepositoryState } from "../loreProvider/loreProvider";
import { isNewPathChangeType } from "../loreProvider/loreLibParsers";
import { extractFirstRow, toRepoRelativeUriPath } from "../util/util";
import { blameBlockAtLine, LoreBlameBlock } from "./loreBlame";
import { formatDate, outcomeLabel, shortHash } from "./loreBlameFormat";

/** Keeps the ghost text to one short line at the end of the code. */
const SUMMARY_LENGTH = 50;

/** Repo-relative paths without history, per status object; status is replaced, never changed. */
const newPathsCache = new WeakMap<LoreRepositoryState, Set<string>>();

/**
 * Whether `absolutePath` can have blame, given its local changes: the revision does
 * not hold an untracked file, nor the destination of a file added, moved or copied
 * locally, so their audits would fail. The changes are taken as Lore reports them; on a
 * personal branch the status recasts them against the branch point, where files the
 * branch added and committed look new too.
 *
 * Compares repo-relative paths: absolute ones can differ in the case of a Windows drive
 * letter.
 */
export const mayHaveBlame = (
  status: LoreRepositoryState,
  repoRootPath: string,
  absolutePath: string
) => {
  let newPaths = newPathsCache.get(status);
  if (!newPaths) {
    const changes = [
      ...(status.syncedUntrackedChanges ?? status.untrackedChanges),
      ...(status.syncedUnstagedChanges ?? status.unstagedChanges).filter(
        (change) => isNewPathChangeType(change.type)
      ),
      ...status.stagedChanges.filter((change) =>
        isNewPathChangeType(change.type)
      ),
    ];
    newPaths = new Set(
      changes.map((change) => change.path.replace(/\\/g, "/"))
    );
    newPathsCache.set(status, newPaths);
  }
  return !newPaths.has(toRepoRelativeUriPath(repoRootPath, absolutePath));
};

/** The block of the editor's 0-based `line`; Lore numbers lines from 1. */
export const blameForLine = (
  blocks: readonly LoreBlameBlock[],
  line: number
): LoreBlameBlock | undefined => blameBlockAtLine(blocks, line + 1);

/** What follows the cursor's line, or undefined to show nothing yet. */
export const ghostTextLabel = (block: LoreBlameBlock): string | undefined => {
  const details = block.details;
  if (details && (details.date || details.author || details.message)) {
    const summary = extractFirstRow(details.message ?? "");
    return [
      [details.author, formatDate(details.date)].filter(Boolean).join(", "),
      summary.length > SUMMARY_LENGTH
        ? summary.substring(0, SUMMARY_LENGTH - 1) + "…"
        : summary,
    ]
      .filter(Boolean)
      .join(" • ");
  }
  if (details) {
    // The lookup failed and left only the hash.
    return shortHash(details.hash);
  }
  if (block.revision && block.linked) {
    return vscode.l10n.t("{0} (linked repository)", shortHash(block.revision));
  }
  if (block.revision) {
    // Details arrive shortly after the block; a hash flashing first would flicker.
    return undefined;
  }
  return outcomeLabel(block.outcome);
};
