// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { lore } from "@lore-vcs/sdk";

export interface OfflineRepo {
  /** Absolute path to the repository root. */
  root: string;
  /** Absolute path to a file within the repo. */
  filePath(relative: string): string;
  /** Write a file (creating parent dirs) within the repo. */
  writeFile(relative: string, contents: string): string;
  /** Flush pending writes and remove the repo from disk. */
  dispose(): Promise<void>;
}

/**
 * Create a throwaway local Lore repository backed by a temp directory. Offline
 * repos support status/stage/commit/diff/history locally; only push/sync and
 * remote monitoring are unavailable. Callers MUST await dispose() when done.
 */
export const makeOfflineRepo = async (): Promise<OfflineRepo> => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lore-test-"));
  // repositoryUrl can be any string for a local-only repo.
  await lore
    .repositoryCreate(
      { repositoryPath: root, offline: true },
      { repositoryUrl: "lore-test-repo" }
    )
    .waitAsync();

  return {
    root,
    filePath: (relative: string) => path.join(root, relative),
    writeFile: (relative: string, contents: string) => {
      const full = path.join(root, relative);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, contents);
      return full;
    },
    dispose: async () => {
      // Force pending async writes to complete before deleting — otherwise the
      // lore lib may still hold file handles. (provider teardown's lore.shutdown()
      // flushes implicitly, but that does not run between tests.)
      try {
        await lore.repositoryFlush({ repositoryPath: root }, {}).waitAsync();
      } catch {
        // best-effort; still attempt cleanup below
      }
      // maxRetries covers the brief window where handles are released after flush.
      fs.rmSync(root, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 250,
      });
    },
  };
};
