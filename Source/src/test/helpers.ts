// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as path from "path";
import { lore } from "@lore-vcs/sdk";
import type { LoreSourceControl } from "../sourceControlProvider/loreSourceControl";
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import { createNullLogger, Uri } from "./vscodeMock";
import { OfflineRepo } from "./fixtures/offlineRepo";

const OFFLINE = { preferOffline: true } as const;

/** Construct a provider wired to an offline repo, with a null logger. */
export const createProvider = (root: string): LoreLibProvider =>
  new LoreLibProvider(root, "", createNullLogger() as any, {});

/**
 * A minimal stand-in for LoreSourceControl that the UI providers only use to reach
 * the underlying provider, repo root and workspace folder — avoids constructing the
 * full SCM object. `folder` sets the workspace folder's position, name and path, which
 * the shared views use to order, label and key repositories; `path` defaults to the
 * repo root and lets two folders stand in for working copies of one repository.
 */
export const fakeSourceControl = (
  provider: LoreLibProvider,
  root: string,
  folder: { index?: number; name?: string; path?: string } = {}
): LoreSourceControl =>
  ({
    getLoreProvider: () => provider,
    getRepoRootPath: () => root,
    getRepositoryId: () => provider.status().repositoryId,
    getWorkspaceFolder: () => ({
      uri: Uri.file(folder.path ?? root),
      name: folder.name ?? path.basename(folder.path ?? root),
      index: folder.index ?? 0,
    }),
  }) as unknown as LoreSourceControl;

/**
 * Refresh status using the local/offline path with a full working-tree scan (mirrors
 * the real init flow). Tests write files straight to disk, with no file watcher to flag
 * them, so a scan is the only way those writes reach status. The watcher-driven path —
 * {@link LoreLibProvider.markFilesDirty} followed by {@link refreshTracked} — has its own
 * tests.
 */
export const refresh = (provider: LoreLibProvider) =>
  provider.refreshStatus({ ...OFFLINE, scan: true });

/** Refresh status from the tracked state only, as the file watcher path does. */
export const refreshTracked = (provider: LoreLibProvider) =>
  provider.refreshStatus(OFFLINE);

/** Write the given files, stage them, and commit. Returns the absolute paths written. */
export async function commitFiles(
  provider: LoreLibProvider,
  repo: OfflineRepo,
  files: Record<string, string>,
  message: string
): Promise<string[]> {
  const paths = Object.entries(files).map(([rel, content]) =>
    repo.writeFile(rel, content)
  );
  await provider.stage(paths);
  await provider.commit(message);
  await refresh(provider);
  return paths;
}

/**
 * Rename a committed file on disk and record the move with Lore, the way `lore mv` does.
 * `staged` picks between a staged move and a working-tree ("dirty") one — the two reach
 * status as the same MOVE action, differing only in the staged flag.
 */
export async function moveFile(
  repo: OfflineRepo,
  from: string,
  to: string,
  { staged }: { staged: boolean }
): Promise<void> {
  fs.renameSync(repo.filePath(from), repo.filePath(to));
  const globalArgs = { repositoryPath: repo.root, offline: true };
  const args = { fromPath: repo.filePath(from), toPath: repo.filePath(to) };
  await (
    staged
      ? lore.fileStageMove(globalArgs, args)
      : lore.fileDirtyMove(globalArgs, args)
  ).waitAsync();
}
