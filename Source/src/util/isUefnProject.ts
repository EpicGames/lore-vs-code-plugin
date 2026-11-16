// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { readdirSync } from "fs";

/**
 * A Lore repository is treated as a UEFN project when its root contains a `*.uefnproject` file.
 *
 * This lives at the activation level (rather than inside the provider) so both the activate()
 * mutual-exclusivity decision and the per-folder provider selection use the same signal.
 *
 * @param repoRootPath absolute path to the Lore repository root
 */
export function isUefnRepo(repoRootPath: string): boolean {
  try {
    return readdirSync(repoRootPath).some((file) =>
      file.toLocaleLowerCase().endsWith(".uefnproject")
    );
  } catch {
    return false;
  }
}
