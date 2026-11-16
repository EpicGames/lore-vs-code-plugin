// SPDX-FileCopyrightText: 2026 Epic Games, Inc.
// SPDX-License-Identifier: MIT
import { LoreLibProvider } from "../loreProvider/loreLibProvider";
import {
  ActivationContext,
  CreateProviderArgs,
  ExtraCommandContext,
  LoreVSCodeCommand,
  Overlay,
} from "./overlayTypes";

/**
 * This module provides a seam point for creating alternative builds. An overlay build overwrites this
 * file to add extended behavior.
 */
export const overlay: Overlay = {
  logChannelName: "Lore",
  scmProviderId: "lore",
  commitsViewId: "lore-vs-code.views.commits",
  fileHistoryViewId: "lore-vs-code.views.fileHistory",
  branchesViewId: "lore-vs-code.views.branches",
  branchDiffViewId: "lore-vs-code.views.branchDiff",

  shouldActivate: ({ anyUefn }: ActivationContext): boolean => !anyUefn,

  buildExtraCommands: (_ctx: ExtraCommandContext): LoreVSCodeCommand[] => [],

  fileExtensionIconPaths: {},

  nativeLogFilePrefix: "lore-vs-code-plugin",

  diagnosticsLogFileName: "lore-vs-code-resources.log",

  createProvider: (args: CreateProviderArgs): LoreLibProvider =>
    new LoreLibProvider(
      args.repoRootPath,
      args.workspaceRelativePath,
      args.logger,
      args.developerOptions
    ),
};
