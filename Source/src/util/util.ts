// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { commands } from "vscode";
import * as path from "path";

/**
 * Convert a file system path into a repo-root-relative path using forward
 * slashes, cross-platform. Absolute paths are made relative to repoRootPath
 * (handling OS separators and Windows drive-letter case via path.relative);
 * already-relative paths are passed through with separators normalized.
 */
export const toRepoRelativeUriPath = (
  repoRootPath: string,
  filePath: string
): string => {
  const relative = path.isAbsolute(filePath)
    ? path.relative(repoRootPath, filePath)
    : filePath;
  return relative.split(path.sep).join("/");
};

export const removePrefix = (txt: string, prefix: string) => {
  if (txt && txt.startsWith(prefix)) {
    return txt.substring(prefix.length);
  }
  return txt;
};

export const enableFeatureFlags = (flagsToEnable: string[]) => {
  flagsToEnable.forEach((flag) =>
    commands.executeCommand("setContext", flag, true)
  );
};

export const extractFirstRow = (message: string) => {
  const trimmed = message.trim();
  const newLineIdx = trimmed.indexOf("\n");
  if (newLineIdx >= 0) {
    return trimmed.substring(0, newLineIdx).trim();
  }
  return trimmed;
};

export const substringAfterLastOccurence = (str: string, separator: string) => {
  const idx = str.lastIndexOf(separator);
  return idx >= 0 ? str.substring(idx + 1) : str;
};

export const errorMessage = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * Whether `absolutePath` is under `repoRootPath`. `paths` is the platform's path module,
 * a parameter so both platforms' rules can be tested: on Windows a file on another drive
 * has no relative path, and `path.relative` answers an absolute one instead.
 */
export const isInsideRepository = (
  repoRootPath: string,
  absolutePath: string,
  paths: Pick<typeof path, "relative" | "isAbsolute" | "sep"> = path
) => {
  const relative = paths.relative(repoRootPath, absolutePath);
  return (
    relative !== "" &&
    !paths.isAbsolute(relative) &&
    relative !== ".." &&
    !relative.startsWith(`..${paths.sep}`)
  );
};

const METADATA_DIR_NAMES = [".lore", ".urc"];

/**
 * Whether a path relative to the repository root is in a Lore metadata directory. Both
 * names are protected whichever one the repository uses: writing `.lore` into a `.urc`
 * repository would make it the metadata directory on the next start. The comparison
 * ignores case and trailing dots and spaces, which macOS and Windows file systems ignore
 * too.
 */
export const isInMetadataDirectory = (relativePath: string): boolean => {
  const [topLevel] = relativePath.split(/[\\/]/);
  return METADATA_DIR_NAMES.includes(
    topLevel.replace(/[. ]+$/, "").toLowerCase()
  );
};

/**
 * Drop the changes whose path or origin would resolve outside the repository, or into
 * its metadata directory. The paths partly come from revisions a server sent, so they
 * are untrusted: one with `..` segments would otherwise reach the UI, and a revert of it
 * would delete or overwrite a file outside the repository, or Lore's own database.
 */
export const trustedChanges = <T extends { path: string; fromPath?: string }>(
  repoRootPath: string,
  changes: T[]
): T[] => {
  const isTrusted = (relativePath: string) => {
    const absolutePath = path.join(repoRootPath, relativePath);
    return (
      isInsideRepository(repoRootPath, absolutePath) &&
      !isInMetadataDirectory(path.relative(repoRootPath, absolutePath))
    );
  };
  return changes.filter(
    (change) =>
      isTrusted(change.path) && (!change.fromPath || isTrusted(change.fromPath))
  );
};

/**
 * The value stored under `key` in `record` itself, ignoring what it inherits. For keys
 * built from file names, server data or URIs: on a plain object `constructor` or
 * `toString` would otherwise find the inherited function.
 */
export const ownProperty = <T>(
  record: Readonly<Record<string, T>>,
  key: string
): T | undefined =>
  Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
