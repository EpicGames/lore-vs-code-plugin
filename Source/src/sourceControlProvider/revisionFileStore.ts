// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as path from "path";
import { LogOutputChannel } from "vscode";
import { LoreProvider, LoreRevisionObject } from "../loreProvider/loreProvider";
import { exists, mkdtemp, rmdirSync, unlink } from "../util/fsPromise";

/**
 * Cap on remembered revision-object lookups.
 *
 * The key is (path, revision), so on a branch that commits frequently — a UEFN
 * snapshot branch advances on every save — this grows without bound over a session.
 * Entries are small, so this is a hygiene bound rather than a fix for observed
 * growth; it exists so the collection cannot be the answer to "what grew?".
 */
const MAX_REVISION_OBJECTS = 2048;

/**
 * Cap on materialised revision files kept on disk.
 *
 * Each entry is a *full copy* of a file at some revision, written to hold the left
 * side of a diff. One is produced per distinct content hash, and nothing removes them
 * until dispose(). Repeatedly editing and saving a large file therefore accumulates a
 * copy per revision for the lifetime of the window — unbounded disk, not memory, but
 * unbounded resource use either way.
 */
const MAX_REVISION_FILES = 256;

/**
 * Materializes file contents at a given revision to a temp directory, caching
 * revision-object lookups and reusing the on-disk output per content hash.
 *
 * Extracted from LoreSourceControl so the revision-fetch logic depends only on a
 * LoreProvider + repo root (no SourceControl/SCM machinery) and can be tested in
 * isolation against a real repository.
 */
export class RevisionFileStore {
  private revisionObjectCache: Map<string, LoreRevisionObject> = new Map<
    string,
    LoreRevisionObject
  >();
  /**
   * Materialised files, in insertion order, so the oldest can be evicted first.
   * A Map is used purely for its ordering guarantee; the value is the absolute path.
   */
  private materialisedFiles: Map<string, string> = new Map<string, string>();
  private tmpDir = "";

  constructor(
    private readonly loreProvider: LoreProvider,
    private readonly repoRootPath: string,
    private readonly logger: LogOutputChannel,
    /**
     * Overridable so eviction can be tested without producing 256 real revisions;
     * every commit in that setup is a genuine SDK round trip and the test takes
     * longer than the whole rest of the suite. Production always uses the default.
     */
    private readonly maxRevisionFiles: number = MAX_REVISION_FILES
  ) {}

  private async getTempDir(): Promise<string> {
    if (this.tmpDir) {
      return this.tmpDir;
    }
    this.tmpDir = await mkdtemp();
    return this.tmpDir;
  }

  async getRevisionObject(
    filePath: string,
    revision: string
  ): Promise<LoreRevisionObject> {
    const cacheKey = `${filePath}:${revision}`;
    this.logger.debug(`Reading file info for ${cacheKey}`);
    let currentRevisionObject = this.revisionObjectCache.get(cacheKey);
    if (!currentRevisionObject) {
      currentRevisionObject = await this.loreProvider.fileInfo(
        filePath,
        revision
      );
      this.revisionObjectCache.set(cacheKey, currentRevisionObject);
      // Oldest-first eviction. Map preserves insertion order, so the first key is the
      // least recently *added*; that is good enough here, since the working set is the
      // handful of files currently open in diffs.
      while (this.revisionObjectCache.size > MAX_REVISION_OBJECTS) {
        const oldest = this.revisionObjectCache.keys().next();
        if (oldest.done) {
          break;
        }
        this.revisionObjectCache.delete(oldest.value);
      }
    }
    return currentRevisionObject;
  }

  /**
   * Drops the oldest materialised files once the cap is exceeded.
   *
   * Eviction only forgets them: a later request for the same hash re-materialises it,
   * so this trades a rare extra fetch for a bounded temp directory. Unlink failures are
   * ignored — the file may still be open in a diff editor, and the directory is removed
   * wholesale on dispose anyway.
   */
  private async evictMaterialisedFiles(): Promise<void> {
    while (this.materialisedFiles.size > this.maxRevisionFiles) {
      const oldest = this.materialisedFiles.entries().next();
      if (oldest.done) {
        return;
      }
      const [hash, filePath] = oldest.value;
      this.materialisedFiles.delete(hash);
      try {
        await unlink(filePath);
      } catch {
        this.logger.debug(`Could not remove cached revision file ${filePath}`);
      }
    }
  }

  async getRevisionFile(localPath: string, revision?: string): Promise<string> {
    const filePath = path.isAbsolute(localPath)
      ? localPath
      : path.join(this.repoRootPath, localPath);

    const isUntrackedFile = this.loreProvider
      .status()
      .untrackedChanges.some(
        (untracked) => path.join(this.repoRootPath, untracked.path) === filePath
      );
    if (!revision && isUntrackedFile) {
      throw new Error("Cannot fetch revision of an untracked file");
    }

    const fileRevision = revision
      ? revision
      : this.loreProvider.status().localRevision.hash;

    const currentRevisionObject = await this.getRevisionObject(
      filePath,
      fileRevision
    );
    const hash = currentRevisionObject.hash;

    const tempDir = await this.getTempDir();
    const outputPath = path.join(tempDir, hash);
    this.logger.debug(`Output path ${outputPath}`);

    const fileExists = await exists(outputPath);
    if (!fileExists) {
      await this.loreProvider.saveRevision(filePath, outputPath, revision);
      this.logger.debug(`Saved ${outputPath}`);
    }
    // Re-inserting moves an existing hash to the back of the eviction order, so files
    // still being diffed are not evicted out from under an open editor.
    this.materialisedFiles.delete(hash);
    this.materialisedFiles.set(hash, outputPath);
    await this.evictMaterialisedFiles();
    return outputPath;
  }

  dispose(): void {
    this.revisionObjectCache.clear();
    this.materialisedFiles.clear();
    if (this.tmpDir) {
      rmdirSync(this.tmpDir);
    }
  }
}
