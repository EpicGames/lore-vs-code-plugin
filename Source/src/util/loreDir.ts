// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import * as fs from "fs";
import * as path from "path";

/**
 * Resolve the metadata directory name for a repository root: ".urc" when present (and ".lore" is
 * not), otherwise ".lore".
 */
export const resolveLoreDirName = (root: string): string =>
  fs.existsSync(path.join(root, ".urc")) &&
  !fs.existsSync(path.join(root, ".lore"))
    ? ".urc"
    : ".lore";
